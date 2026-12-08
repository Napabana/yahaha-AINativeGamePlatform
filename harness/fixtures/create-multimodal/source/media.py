"""Render the two motorcycle settings and the original rail motion reference in place."""
from pathlib import Path
from math import sin, pi
from subprocess import Popen, PIPE
import os
from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parents[1]
W, H = 640, 360
FF = os.environ.get('FFMPEG', 'ffmpeg')
BIKE = ROOT / 'motorcycle'
VIDEO = ROOT / '04-video'
EXPECTED = ROOT / 'expected'
for directory in (BIKE, VIDEO, EXPECTED):
    directory.mkdir(exist_ok=True)


def font(size):
    for name in ('arialbd.ttf', 'DejaVuSans-Bold.ttf'):
        try:
            return ImageFont.truetype(name, size)
        except OSError:
            pass
    return ImageFont.load_default(size=size)


def bike():
    im = Image.new('RGBA', (600, 320))
    d = ImageDraw.Draw(im)
    ink, metal, paint = '#172e39', '#82a0a9', '#14bcb8'
    for x in (135, 468):
        d.ellipse((x-65, 151, x+65, 281), fill=ink)
        d.ellipse((x-48, 168, x+48, 264), fill='#c5d9d8', outline=metal, width=5)
        for n in range(12):
            t=n*pi/6
            d.line((x,216,x+45*sin(t),216+45*sin(t+pi/2)), fill=metal,width=3)
        d.ellipse((x-18,198,x+18,234),fill=ink)
    d.line([(135,216),(257,184),(217,112),(135,216)],fill=metal,width=14)
    d.line([(468,216),(416,111),(397,76)],fill='#d7aa62',width=13)
    d.polygon([(72,119),(167,108),(231,139),(290,102),(360,86),(402,104),(428,138),(382,159),(348,214),(243,217),(190,159),(112,151)], fill=ink)
    d.polygon([(76,115),(165,103),(224,128),(173,146),(110,139)],fill=paint)
    d.polygon([(214,139),(274,108),(323,75),(369,79),(405,101),(393,127),(310,160),(251,163)],fill=paint)
    d.polygon([(253,174),(314,171),(389,135),(352,203),(275,205)],fill='#138384')
    d.polygon([(282,150),(366,111),(386,112),(309,157)],fill='#ff993e')
    d.polygon([(389,92),(416,61),(438,59),(428,95),(447,115),(412,130)],fill=ink)
    d.polygon([(399,93),(421,68),(432,65),(424,92)],fill='#79cad6')
    d.line([(418,112),(437,106)],fill='#fff4bd',width=6)
    d.line([(149,99),(193,100),(221,119)],fill=ink,width=12)
    d.line([(379,94),(367,70),(342,66)],fill=ink,width=7)
    d.text((261,158),'27',font=font(28),fill='white')
    im.save(BIKE/'bike-27.png')


def landscape(grass):
    im=Image.new('RGB',(W,H))
    d=ImageDraw.Draw(im)
    for y in range(H):
        d.line((0,y,W,y), fill=(113+y//3,184+y//7,210-y//8))
    d.ellipse((480,30,540,90), fill='#fff0bb')
    if grass:
        for y,col,amp in [(158,'#819a76',16),(180,'#9fb865',18),(211,'#718f54',14)]:
            d.polygon([(x,y+amp*sin(x/91)) for x in range(-2,W+5,4)]+[(W,H),(0,H)],fill=col)
        for x,y in [(105,151),(187,158),(520,157)]:
            d.line((x,y,x,y+39), fill='#e8e9c9',width=3)
            for a in (0,2*pi/3,4*pi/3):
                d.line((x,y,x+20*sin(a),y-20*sin(a+pi/2)),fill='#fff4d8',width=3)
    else:
        d.polygon([(0,148),(96,81),(155,126),(272,30),(362,120),(435,74),(525,130),(608,72),(640,99),(640,H),(0,H)],fill='#526e86')
        d.polygon([(219,73),(272,30),(309,70),(281,61),(269,71),(253,60)],fill='#e6f0ee')
        d.polygon([(0,163),(130,126),(204,170),(321,118),(471,168),(568,121),(640,135),(640,H),(0,H)],fill='#3f746c')
        for x in range(0,640,18):
            y=178+int(10*sin(x/24))
            d.polygon([(x,y),(x+8,y-26),(x+16,y)],fill='#30594c')
    road=[(335,172),(394,187),(368,199),(265,216),(227,230),(251,244),(389,269),(516,310),(610,360),(104,360),(153,308),(235,269),(209,253),(159,235),(188,214),(325,197),(369,187)]
    d.polygon(road,fill='#465659')
    d.line([(355,359),(331,318),(295,294)],fill='#f7cf7e',width=5)
    d.line([(273,278),(239,265)],fill='#f7cf7e',width=3)
    im.save(BIKE/('prairie.png' if grass else 'mountain.png'))


def sprite(name):
    im=Image.open(ROOT/'03-images'/name).convert('RGBA')
    return im.crop(im.getbbox())


train, coin, dog = [sprite(n) for n in ('metro-07.png','paw-coin.png','snoopy-runner.png')]
sky=Image.new('RGB',(W,H),'#f0cca9')
bg=ImageDraw.Draw(sky)
for y in range(136):
    bg.line((0,y,W,y),fill=(124+y//2,184+y//4,207-y//5))
for x in range(-8,W,31):
    y=69+int(13*sin(x/28))
    bg.rectangle((x,y,x+24,132),fill='#8099a0')
    for yy in range(y+5,126,10):
        bg.line((x+5,yy,x+17,yy),fill='#b8c5bd',width=2)
bg.polygon([(0,123),(640,123),(640,360),(0,360)],fill='#726552')
for lane in (-1,0,1):
    for edge in (-.35,.35):
        bg.line((320+9*(lane+edge),122,320+220*(lane+edge),360),fill='#d7d1ba',width=4)


def paste(im, asset, x, foot, height):
    h=max(1,int(height))
    sized=asset.resize((max(1,round(asset.width*h/asset.height)),h),Image.Resampling.LANCZOS)
    im.paste(sized,(int(x-sized.width/2),int(foot-h)),sized)


def lane_x(lane,z):
    return 320+lane*(10+202*z)


def frame(t, replacement):
    im=sky.copy()
    d=ImageDraw.Draw(im)
    for k in range(17):
        z=((k/17+t*.19)%1)**2
        y=123+257*z
        for lane in (-1,0,1):
            x=lane_x(lane,z)
            w=3+56*z
            d.line((x-w,y,x+w,y),fill='#514a42',width=max(1,round(z*6)))
    d.line((26,108,26,226),fill='#4c5a58',width=5)
    d.line((26,108,604,108,604,226),fill='#4c5a58',width=4)
    for contact, lane, kind in [(2.0,0,'train'),(4.1,-1,'barrier'),(7.95,0,'gate')]:
        z=((t-contact+2.6)/2.6)**2 if t>=contact-2.6 else -1
        if not 0<z<1.42: continue
        x,y=lane_x(lane,z),124+180*z
        w=8+52*z
        if kind=='train':
            paste(im,train,x,y,8+160*z)
        elif kind=='barrier':
            d.rectangle((x-w,y-24*z,x+w,y),fill='#d45e42',outline='#613e38')
            for dx in (-.6,0,.6):
                d.line((x+w*dx-4*z,y,x+w*dx+5*z,y-22*z),fill='#ffe4a8',width=max(1,int(6*z)))
        else:
            d.line((x-w,y,x-w,y-80*z,x+w,y-80*z,x+w,y),fill='#233d52',width=max(1,int(9*z)))
            d.line((x-w,y-66*z,x+w,y-66*z),fill='#ffbd57',width=max(1,int(13*z)))
    for i in range(5):
        z=(t-(6.25+i*.23)+1.7)/1.7
        if 0<z<1: paste(im,coin,320,130+164*z*z,5+30*z*z)
    lane=-min(1,max(0,(t-1.45)/.65))+min(1,max(0,(t-5.5)/.65))
    x=lane_x(lane,.91)
    jump=max(0,1-((t-4.12)/.54)**2)*62
    low=7.55<t<8.48
    y=299-jump+2*sin(t*15)
    d.ellipse((x-22,296,x+22,302),fill='#554b42')
    height=39 if low else 68
    if replacement:
        paste(im,dog,x,y,height)
    else:
        top=y-height
        d.line((x-7,y-16,x-14,y,x-20,y),fill='#26364e',width=7)
        d.line((x+5,y-18,x+11,y-3,x+18,y-3),fill='#26364e',width=7)
        d.rounded_rectangle((x-14,top+17,x+14,y-15),radius=6,fill='#277d77')
        d.ellipse((x-12,top,x+12,top+22),fill='#7bba54',outline='#325648',width=3)
        d.rounded_rectangle((x-9,top+24,x+10,top+36),radius=3,fill='#efb950')
    label='START' if t<1.45 else 'LEFT' if t<3.55 else 'JUMP' if t<5.4 else 'RIGHT / COINS' if t<7.55 else 'SLIDE' if t<8.5 else 'STATION'
    d.rounded_rectangle((14,14,174,45),radius=7,fill='#263947')
    d.text((25,20),label,font=font(15),fill='#fff3d7')
    return im


if __name__=='__main__':
    bike()
    landscape(False)
    landscape(True)
    for swapped,dest in [(False,VIDEO/'run-reference.mp4'),(True,EXPECTED/'replaced-runner.mp4')]:
        cmd=[FF,'-y','-v','error','-f','rawvideo','-pix_fmt','rgb24','-s','640x360','-r','20','-i','pipe:0','-an','-c:v','libx264','-preset','fast','-crf','22','-pix_fmt','yuv420p','-movflags','+faststart',str(dest)]
        with Popen(cmd,stdin=PIPE) as proc:
            for index in range(200):
                proc.stdin.write(frame(index/20,swapped).tobytes())
            proc.stdin.close()
            if proc.wait(): raise RuntimeError('video encode failed')
